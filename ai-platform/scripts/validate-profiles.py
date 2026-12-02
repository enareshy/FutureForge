#!/usr/bin/env python3
"""Check that the enterprise and AI halves of each deployment profile agree with each other.

The two halves live in different namespaces and refer to each other by name (service URLs, network policy
selectors). A typo in one of them renders fine and fails only in a cluster, so this renders every profile pair with
kustomize and checks the references:

* the AI platform calls the enterprise API at the enterprise namespace of the same profile;
* the enterprise API/worker send sync events to, and the enterprise console proxies to, the AI namespace of the profile;
* the network policies on both sides let exactly that traffic through;
* sync is on on both sides, the namespaces differ, and cloud profiles verify the database certificate with a CA mount.

Set KUSTOMIZE to the command that renders a directory (default "kustomize build"; "kubectl kustomize" also works).
Exit code is non-zero when a check fails.
"""
from __future__ import annotations

import os
import shlex
import subprocess
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
AI_DIR = ROOT / "ai-platform" / "infrastructure" / "kubernetes" / "overlays"
ENT_DIR = ROOT / "deploy" / "kubernetes" / "enterprise" / "overlays"
PROFILES = ("shared", "dedicated", "onprem")
CLOUD = {"shared", "dedicated"}

errors: list[str] = []


def fail(profile: str, message: str) -> None:
    errors.append(f"{profile}: {message}")


def render(directory: Path) -> list[dict]:
    command = shlex.split(os.environ.get("KUSTOMIZE", "kustomize build")) + [str(directory)]
    result = subprocess.run(command, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        raise SystemExit(f"{' '.join(command)} failed:\n{result.stderr}")
    return [doc for doc in yaml.safe_load_all(result.stdout) if doc]


def find(docs: list[dict], kind: str, name: str) -> dict | None:
    for doc in docs:
        if doc.get("kind") == kind and doc["metadata"]["name"] == name:
            return doc
    return None


def namespace_of(docs: list[dict]) -> str:
    deployment = next(d for d in docs if d.get("kind") == "Deployment")
    return deployment["metadata"]["namespace"]


def selected_namespaces(policy: dict | None, direction: str) -> set[str]:
    """Namespaces named by kubernetes.io/metadata.name selectors in a policy's ingress or egress rules."""
    found: set[str] = set()
    if not policy:
        return found
    for rule in policy["spec"].get(direction, []) or []:
        for peer in rule.get("from" if direction == "ingress" else "to", []) or []:
            labels = (peer.get("namespaceSelector") or {}).get("matchLabels") or {}
            if "kubernetes.io/metadata.name" in labels:
                found.add(labels["kubernetes.io/metadata.name"])
            expressions = (peer.get("namespaceSelector") or {}).get("matchExpressions") or []
            for expression in expressions:
                if expression.get("key") == "kubernetes.io/metadata.name":
                    found.update(expression.get("values", []))
    return found


def check_profile(profile: str) -> None:
    ai = render(AI_DIR / profile)
    ent = render(ENT_DIR / profile)
    ai_ns, ent_ns = namespace_of(ai), namespace_of(ent)
    if ai_ns == ent_ns:
        fail(profile, f"AI and enterprise share the namespace {ai_ns}; the AI default-deny policies would cut the enterprise pods off")

    ai_config = find(ai, "ConfigMap", "ai-api-config")["data"]
    ent_config = find(ent, "ConfigMap", "helix-config")["data"]

    expected_enterprise = f"http://helix-api.{ent_ns}.svc.cluster.local:3001"
    if ai_config.get("ENTERPRISE_API_BASE_URL") != expected_enterprise:
        fail(profile, f"ENTERPRISE_API_BASE_URL is {ai_config.get('ENTERPRISE_API_BASE_URL')!r}, expected {expected_enterprise!r}")

    expected_ai = f"http://ai-api.{ai_ns}.svc.cluster.local:8000"
    if ent_config.get("AI_SYNC_URL") != f"{expected_ai}/api/v1/ai/sync/events":
        fail(profile, f"AI_SYNC_URL is {ent_config.get('AI_SYNC_URL')!r}, expected {expected_ai}/api/v1/ai/sync/events")
    web = find(ent, "Deployment", "helix-web")
    upstream = {e["name"]: e.get("value") for e in web["spec"]["template"]["spec"]["containers"][0].get("env", [])}
    if upstream.get("AI_API_UPSTREAM") != expected_ai:
        fail(profile, f"AI_API_UPSTREAM is {upstream.get('AI_API_UPSTREAM')!r}, expected {expected_ai!r}")

    if str(ai_config.get("AI_SYNC_ENABLED")).lower() != "true" or str(ent_config.get("AI_SYNC_ENABLED")).lower() != "true":
        fail(profile, "AI sync must be enabled on both sides")

    if ai_ns not in selected_namespaces(find(ent, "NetworkPolicy", "allow-web-and-ai-to-api"), "ingress"):
        fail(profile, f"enterprise policy allow-web-and-ai-to-api does not admit the AI namespace {ai_ns}")
    if ent_ns not in selected_namespaces(find(ai, "NetworkPolicy", "allow-enterprise-to-ai-api"), "ingress"):
        fail(profile, f"AI policy allow-enterprise-to-ai-api does not admit the enterprise namespace {ent_ns}")
    if ent_ns not in selected_namespaces(find(ai, "NetworkPolicy", "allow-ai-egress"), "egress"):
        fail(profile, f"AI policy allow-ai-egress does not allow traffic to the enterprise namespace {ent_ns}")
    for leftover in ("allow-ai-api-egress-backends", "allow-worker-egress-backends", "allow-backup-egress-backends"):
        if find(ai, "NetworkPolicy", leftover):
            fail(profile, f"base policy {leftover} still present: it allows in-cluster data namespaces this profile does not use")

    if find(ai, "Deployment", "web") is None:
        fail(profile, "AI console missing")
    if not find(ai, "Ingress", "web")["spec"]["rules"][0]["host"].startswith("ai."):
        fail(profile, "AI console ingress host was not set for the profile")

    mode = ai_config.get("POSTGRES_SSLMODE", "")
    if not mode:
        fail(profile, "POSTGRES_SSLMODE is not set")
    if profile in CLOUD:
        if mode != "verify-full":
            fail(profile, f"cloud profiles must verify the database certificate (POSTGRES_SSLMODE is {mode!r})")
        for kind, name in [("Deployment", d["metadata"]["name"]) for d in ai if d.get("kind") == "Deployment" and d["metadata"]["name"] != "web"] + [
            ("Job", "ai-db-migrate"),
            ("CronJob", "ai-backup"),
            ("CronJob", "ai-restore-drill"),
        ]:
            doc = find(ai, kind, name)
            spec = doc["spec"]["template"]["spec"] if kind != "CronJob" else doc["spec"]["jobTemplate"]["spec"]["template"]["spec"]
            mounts = [m["name"] for m in spec["containers"][0].get("volumeMounts", [])]
            if "db-ca" not in mounts:
                fail(profile, f"{kind}/{name} does not mount the database CA bundle")
        if find(ai, "Secret", "ai-api-secrets") or find(ai, "Secret", "ai-restore-secret"):
            fail(profile, "a placeholder Secret is still rendered in a cloud profile (the ExternalSecrets must replace it)")
        for external in ("ai-api-secrets", "ai-restore-secret"):
            if find(ai, "ExternalSecret", external) is None:
                fail(profile, f"ExternalSecret {external} missing")
        if ai_config.get("LLM_PROVIDER") != "bedrock":
            fail(profile, f"cloud profiles use Bedrock through the pod role (LLM_PROVIDER is {ai_config.get('LLM_PROVIDER')!r})")
        if ai_config.get("S3_ENDPOINT") != "":
            fail(profile, "cloud profiles use AWS S3 itself: S3_ENDPOINT must be empty")
    else:
        if ai_config.get("LLM_PROVIDER") in {"mock", "bedrock", "openai", None}:
            fail(profile, f"onprem must use a self-hosted model server (LLM_PROVIDER is {ai_config.get('LLM_PROVIDER')!r})")
        secret = find(ai, "Secret", "ai-api-secrets")
        for key in ("LLM_BASE_URL", "LLM_CHAT_MODEL", "LLM_EMBEDDING_MODEL"):
            if secret is not None and key in (secret.get("stringData") or {}):
                fail(profile, f"the placeholder Secret still sets {key}, which would shadow the ConfigMap value with an empty string")
        for doc in ai:
            if doc.get("kind") != "NetworkPolicy" or doc["metadata"]["name"] != "allow-ai-egress":
                continue
            for rule in doc["spec"]["egress"]:
                for peer in rule.get("to", []):
                    if (peer.get("ipBlock") or {}).get("cidr") == "0.0.0.0/0":
                        fail(profile, "an air-gapped profile must not allow egress to 0.0.0.0/0")
        images = {c["image"] for d in ai if d.get("kind") in {"Deployment", "Job"} for c in d["spec"]["template"]["spec"]["containers"]}
        outside = sorted(i for i in images if not i.startswith("registry.local/"))
        if outside:
            fail(profile, f"onprem images must come from the local registry, found {outside}")


def main() -> int:
    for profile in PROFILES:
        check_profile(profile)
    if errors:
        print("Profile consistency check FAILED:")
        for err in errors:
            print(f"  - {err}")
        return 1
    print(f"Profile consistency OK ({', '.join(PROFILES)})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
