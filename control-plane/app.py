"""
Local Python control plane for JarvisLabs LTX-2.5 VM.
Runs on :8001 (uv). Fronts the JarvisLabs control plane (Bearer JL_API_KEY)
so Next.js never needs to talk to backend*.jarvislabs.net directly.

UV:  uv sync && uv run uvicorn app:app --host 127.0.0.1 --port 8001 --reload

Endpoints:
  GET  /health
  GET  /vm/status?machine_id=  -> control-plane status + cached gateway_url
  POST /vm/resume
  POST /vm/pause
  POST /vm/ensure-running  (blocks until Running, ~60-120s — use with 300s timeout)
  GET  /vm/gateway
"""
from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Any

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

# Load env from repo root (.env.local is gitignored, .env is fallback)
HERE = Path(__file__).parent
REPO = HERE.parent
for p in [REPO / ".env.local", REPO / ".env", HERE / ".env"]:
    if p.exists():
        load_dotenv(p, override=False)

app = FastAPI(title="LTX control-plane", version="0.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# JarvisLabs region sharding (from SDK constants.py)
REGION_URLS: dict[str, str] = {
    "india-chennai-01": "https://backendc.jarvislabs.net/",
    "india-noida-01": "https://backendn.jarvislabs.net/",
    "europe-01": "https://backendeu.jarvislabs.net/",
}
ALIAS_TO_REGION = {
    "IN1": "india-chennai-01",
    "IN2": "india-noida-01",
    "EU1": "europe-01",
    "india-chennai-01": "india-chennai-01",
    "india-noida-01": "india-noida-01",
    "europe-01": "europe-01",
}
DEFAULT_REGION = os.environ.get("JARVISLABS_REGION") or os.environ.get("JL_REGION") or ""
DEFAULT_REGION = ALIAS_TO_REGION.get(DEFAULT_REGION, DEFAULT_REGION) if DEFAULT_REGION else ""

STATE_FILE = HERE / "state.json"
POLL_INTERVAL = 3.0
POLL_TIMEOUT = 600.0


def _env(name: str) -> str | None:
    v = os.environ.get(name)
    if v and v.strip():
        return v.strip()
    return None


def _log(msg: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def cfg():
    env_mid = _env("MACHINE_ID") or _env("JARVISLABS_MACHINE_ID") or _env("JL_MACHINE_ID")
    token = _env("JL_API_KEY") or _env("JARVISLABS_API_KEY")
    st = _load_state()
    st_mid = st.get("machine_id")
    hist = st.get("machine_id_history") or []
    # Lineage resolution: a machine_id stored in state.json wins when it belongs to the
    # same instance as the env seed (env in history / equals state). A brand-new env id
    # (user pointed at a different instance) takes over and re-seeds the lineage.
    mid = st_mid if (st_mid and (not env_mid or env_mid == st_mid or env_mid in hist)) else env_mid
    # state.json is authoritative only when it refers to the resolved instance;
    # a stale state.json (different machine_id) must never drive gateway/region.
    state_is_current = bool(mid) and st_mid == mid
    # Gateway URL is dynamic — prefer cached state.json (rotates on resume), fallback to env
    gateway = st.get("gateway_url") if state_is_current else None
    if not gateway:
        gateway = _env("JARVISLABS_VIDEO_URL")
    direct = _env("JARVISLABS_DIRECT_URL")
    raw_region = st.get("region") if state_is_current else None
    if not raw_region:
        raw_region = _env("JARVISLABS_REGION") or _env("JL_REGION") or DEFAULT_REGION
    region = ALIAS_TO_REGION.get(raw_region, raw_region) if raw_region else ""
    # empty means auto-detect (try IN1/IN2/EU1 in order)
    template = _env("JARVISLABS_TEMPLATE") or "pytorch"
    instance_name = _env("JARVISLABS_INSTANCE_NAME") or "Name me"
    gpu_type = _env("JARVISLABS_GPU_TYPE") or "RTX-PRO6000"
    return {
        "machine_id": mid,
        "token": token,
        "gateway": gateway,
        "direct": direct,
        "region": region,
        "template": template,
        "instance_name": instance_name,
        "gpu_type": gpu_type,
    }


def _base_url(region: str) -> str:
    if region and region in REGION_URLS:
        return REGION_URLS[region]
    # auto-detect fallback: prefer IN1 (RTX Pro 6000 lives only there) but don't assume
    if DEFAULT_REGION and DEFAULT_REGION in REGION_URLS:
        return REGION_URLS[DEFAULT_REGION]
    return REGION_URLS["india-chennai-01"]


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _load_state() -> dict[str, Any]:
    if STATE_FILE.exists():
        try:
            return json.loads(STATE_FILE.read_text(encoding="utf-8"))
        except Exception:
            return {}
    return {}


def _save_state(patch: dict[str, Any]) -> dict[str, Any]:
    cur = _load_state()
    cur.update(patch)
    # Maintain lineage so cfg() can recognize a rotated machine_id as the same instance.
    if patch.get("machine_id"):
        new_id = str(patch["machine_id"])
        cur["machine_id_history"] = [new_id] + [
            str(i) for i in cur.get("machine_id_history", []) if str(i) != new_id
        ][:9]
    cur["updated_at"] = time.time()
    STATE_FILE.write_text(json.dumps(cur, indent=2), encoding="utf-8")
    return cur


def _instance_to_gateway(inst: dict[str, Any] | None, region: str, machine_id: str) -> str | None:
    if not inst:
        return None
    # Prefer the clean API endpoint from `endpoints` (list or dict) over the
    # lab UI url (which may contain a /lab?token=... path unsuitable for API calls).
    eps = inst.get("endpoints")
    if isinstance(eps, dict):
        for v in eps.values():
            if isinstance(v, str) and ("notebooksll.jarvislabs" in v or "notebooksc.jarvislabs" in v):
                return v.rstrip("/")
            if isinstance(v, str) and "jarvislabs.net" in v:
                return v.rstrip("/")
    if isinstance(eps, list):
        for v in eps:
            if isinstance(v, str) and ("notebooksll.jarvislabs" in v or "notebooksc.jarvislabs" in v):
                return v.rstrip("/")
            if isinstance(v, str) and "jarvislabs.net" in v:
                return v.rstrip("/")
    # Fallback: SDK returns url / vs_url / notebook_url / api_url
    for k in ("url", "vs_url", "notebook_url", "api_url"):
        v = inst.get(k)
        if isinstance(v, str) and v.startswith("http"):
            # Skip lab UI URLs with path/query fragments — they aren't API endpoints.
            if "/lab" in v or "?" in v:
                continue
            return v.rstrip("/")
    # Fallback construct — try notebooksc first (your account), then notebooksll
    # Your .env shows cb6ce84818011.notebooksc, not notebooksll
    for domain in ("notebooksc.jarvislabs.net", "notebooksll.jarvislabs.net"):
        candidate = f"https://{machine_id}.{domain}"
        # Prefer the one matching instance url host if we have it
        if inst and any(isinstance(inst.get(k), str) and domain in inst.get(k, "") for k in ("url", "vs_url")):
            return candidate
    return f"https://{machine_id}.notebooksc.jarvislabs.net"


def _direct_url(inst: dict[str, Any] | None, fallback: str | None) -> str | None:
    """Prefer the live instance public IP for the GPU API (bypasses Cloudflare)."""
    if inst and inst.get("public_ip"):
        return f"http://{inst.get('public_ip')}:6006"
    return fallback


def _adopt_instance(iid: str, inst: dict[str, Any], old_mid: str | None, region: str) -> None:
    """Persist a (re-)discovered machine_id + its live gateway/region into state.json."""
    gw = _instance_to_gateway(inst, region, iid) or _env("JARVISLABS_VIDEO_URL")
    patch: dict[str, Any] = {
        "machine_id": iid,
        "prev_machine_id": old_mid or iid,
        "region": inst.get("region") or region,
        "status": inst.get("status"),
        "instance": inst,
    }
    if gw:
        patch["gateway_url"] = gw
    _save_state(patch)


async def _discover_instance(
    token: str,
    region: str,
    instance_name: str | None = None,
    gpu_type: str | None = None,
    exclude_id: str | None = None,
) -> tuple[str, dict[str, Any]] | None:
    """Find the live instance by listing users/fetch and matching region + non-spot +
    gpu_type + instance_name. Returns (machine_id, instance) when unique, else None.
    This is the self-heal path for rotated machine_ids (JarvisLabs reassigns on resume)."""
    regions = [region] if region else ["india-chennai-01", "india-noida-01", "europe-01"]
    found: list[tuple[str, dict[str, Any]]] = []
    seen: set[str] = set()
    for reg in regions:
        try:
            r = await _jl_get("users/fetch", token, reg)
            if r.status_code != 200:
                continue
            j = r.json()
            lst = j.get("instances") if isinstance(j, dict) else None
            if not isinstance(lst, list):
                continue
            for inst in lst:
                iid = str(inst.get("machine_id") or inst.get("id") or "")
                if not iid or iid in seen or iid == exclude_id:
                    continue
                if inst.get("is_spot"):
                    continue
                if gpu_type and inst.get("gpu_type") != gpu_type:
                    continue
                if instance_name and inst.get("instance_name") != instance_name:
                    continue
                seen.add(iid)
                found.append((iid, inst))
        except Exception:
            continue
        if region:  # a specific region was requested — don't scan others
            break
    if len(found) == 1:
        iid, inst = found[0]
        _log(f"discover machine={iid} region={inst.get('region')} status={inst.get('status')} name={inst.get('instance_name')} gpu={inst.get('gpu_type')}")
        return (iid, inst)
    if len(found) > 1:
        _log(f"discover ambiguous: {len(found)} matches -> {[i for i, _ in found]}")
    return None


async def _jl_get(path: str, token: str, region: str, params: dict[str, Any] | None = None) -> httpx.Response:
    base = _base_url(region)
    url = base.rstrip("/") + "/" + path.lstrip("/")
    async with httpx.AsyncClient(timeout=15) as c:
        return await c.get(url, headers=_auth_headers(token), params=params)


async def _jl_post(path: str, token: str, region: str, params: dict[str, Any] | None = None, json_body: dict[str, Any] | None = None) -> httpx.Response:
    base = _base_url(region)
    url = base.rstrip("/") + "/" + path.lstrip("/")
    async with httpx.AsyncClient(timeout=15) as c:
        return await c.post(url, headers=_auth_headers(token), params=params, json=json_body)


async def fetch_instance(machine_id: str, token: str, region: str) -> dict[str, Any] | None:
    # If region is empty → try all regions until one returns the instance
    regions = [region] if region else list(REGION_URLS.keys())
    # prefer IN1 first for RTX Pro 6000
    if not region:
        regions = ["india-chennai-01", "india-noida-01", "europe-01"]
    for reg in regions:
        # Primary: GET users/fetch/{id}
        try:
            r = await _jl_get(f"users/fetch/{machine_id}", token, reg)
            if r.status_code == 200:
                j = r.json()
                if isinstance(j, dict) and "instance" in j and j["instance"]:
                    return j["instance"]
                if isinstance(j, dict) and j.get("machine_id"):
                    return j
                if isinstance(j, dict) and "instance" in j:
                    return j["instance"]
        except Exception:
            pass
        # Fallback: list + find
        try:
            r = await _jl_get("users/fetch", token, reg)
            if r.status_code == 200:
                j = r.json()
                lst = j.get("instances") if isinstance(j, dict) else None
                if isinstance(lst, list):
                    for inst in lst:
                        if str(inst.get("machine_id") or inst.get("id")) == str(machine_id):
                            return inst
        except Exception:
            pass
        if region:  # if a specific region was requested, don't try others
            break
    return None


async def _detect_region_for_instance(machine_id: str, token: str, preferred: str) -> str:
    """Return the region where this machine_id lives, or preferred as fallback."""
    if preferred:
        inst = await fetch_instance(machine_id, token, preferred)
        if inst:
            return preferred
    for reg in ["india-chennai-01", "india-noida-01", "europe-01"]:
        if reg == preferred:
            continue
        inst = await fetch_instance(machine_id, token, reg)
        if inst:
            return reg
    return preferred or "india-chennai-01"


async def _gateway_healthy(gateway: str | None) -> bool:
    if not gateway:
        return False
    try:
        async with httpx.AsyncClient(timeout=5) as c:
            r = await c.get(gateway.rstrip("/") + "/health")
            if r.status_code == 200:
                j = r.json()
                return bool(j.get("ok") and j.get("uptime_s") is not None)
    except Exception:
        pass
    return False


async def _gateway_model_status(gateway: str | None) -> tuple[bool, bool, str | None]:
    """Return (vm_healthy, model_loaded, model_error) from /health."""
    if not gateway:
        return (False, False, None)
    try:
        async with httpx.AsyncClient(timeout=5) as c:
            r = await c.get(gateway.rstrip("/") + "/health")
            if r.status_code == 200:
                j = r.json()
                vm_ok = bool(j.get("ok"))
                loaded = bool(j.get("model_loaded") is True)
                err = j.get("model_error")
                return (vm_ok, loaded, err)
    except Exception:
        pass
    return (False, False, None)


async def _wait_for_model(gateway: str | None, timeout: float = 180) -> None:
    """Poll /health until model_loaded==true or model_error. Raises 503 on timeout/error."""
    if not gateway:
        return
    deadline = time.time() + timeout
    last_err: str | None = None
    while time.time() < deadline:
        vm_ok, loaded, err = await _gateway_model_status(gateway)
        if err:
            raise HTTPException(status_code=503, detail=f"Model failed to load: {err}")
        if loaded:
            return
        if vm_ok:
            # VM is up but model still loading — keep polling
            await _sleep(3)
            continue
        # VM not yet healthy
        await _sleep(3)
        last_err = err
    raise HTTPException(status_code=504, detail=f"Model still loading after {timeout:.0f}s (last_err={last_err})")


async def poll_status(machine_id: str, token: str, region: str) -> str | None:
    regions = [region] if region else ["india-chennai-01", "india-noida-01", "europe-01"]
    for reg in regions:
        try:
            r = await _jl_get("misc/status", token, reg, params={"machine_id": machine_id})
            if r.status_code == 200:
                j = r.json()
                if isinstance(j, dict):
                    if "status" in j and isinstance(j["status"], str):
                        return j["status"]
                    inst = j.get("instance")
                    if isinstance(inst, dict) and "status" in inst:
                        return inst["status"]
                    if "state" in j:
                        return j["state"]
        except Exception:
            pass
        inst = await fetch_instance(machine_id, token, reg)
        if inst and "status" in inst:
            return inst["status"]
        if region:
            break
    return None


async def wait_until(target: str, machine_id: str, token: str, region: str, timeout: float = POLL_TIMEOUT) -> str:
    """Poll every POLL_INTERVAL until status==target or Failed."""
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        s = await poll_status(machine_id, token, region)
        if s:
            last = s
            if s.lower() == target.lower():
                return s
            if s.lower() == "failed":
                raise HTTPException(status_code=502, detail=f"Instance entered Failed state while waiting for {target} (last={s})")
        await _sleep(POLL_INTERVAL)
    raise HTTPException(status_code=504, detail=f"Timed out waiting for {target} (last={last}, timeout={timeout}s)")


async def _sleep(s: float):
    import asyncio
    await asyncio.sleep(s)


# ---- public helpers ----

class ResumeBody(BaseModel):
    machine_id: str | None = None
    wait: bool = True
    timeout_s: float = POLL_TIMEOUT


class PauseBody(BaseModel):
    machine_id: str | None = None


def _require(mid: str | None, token: str | None):
    if not token:
        raise HTTPException(status_code=503, detail="JL_API_KEY / JARVISLABS_API_KEY not configured on control-plane. Set it in D:\\ai-video\\.env.local (server-only).")
    if not mid:
        raise HTTPException(status_code=503, detail="MACHINE_ID not configured. Set MACHINE_ID in .env.local or pass machine_id in request.")


@app.get("/health")
def health():
    c = cfg()
    st = _load_state()
    return {
        "ok": True,
        "configured": bool(c["token"] and c["machine_id"]),
        "machine_id": c["machine_id"],
        "region": c["region"],
        "cached_gateway": st.get("gateway_url") or c["gateway"],
        "state": st,
    }


@app.get("/vm/status")
async def vm_status(machine_id: str | None = Query(default=None)):
    c = cfg()
    mid = machine_id or c["machine_id"]
    token = c["token"]
    region = c["region"]
    _require(mid, token)
    # auto-detect region if not configured
    if not region:
        region = await _detect_region_for_instance(mid, token, "")
    inst = await fetch_instance(mid, token, region)
    # if still not found, try detect again (machine may have rotated)
    if not inst and not c["region"]:
        region = await _detect_region_for_instance(mid, token, region)
        inst = await fetch_instance(mid, token, region)
    # still nothing -> machine_id likely rotated (JarvisLabs reassigns on resume) -> adopt live instance
    if not inst:
        disc = await _discover_instance(token, region, c["instance_name"], c["gpu_type"], exclude_id=mid)
        if disc:
            new_mid, inst = disc
            _log(f"vm/status machine={mid} -> adopted live machine {new_mid} (rotated)")
            _adopt_instance(new_mid, inst, mid, region)
            mid = new_mid
    s = await poll_status(mid, token, region) if not inst else inst.get("status")
    if not s:
        s = await poll_status(mid, token, region)
    gateway = _instance_to_gateway(inst, region, mid) or c["gateway"]
    if gateway:
        _save_state({"machine_id": mid, "region": region, "gateway_url": gateway, "status": s, "instance": inst})
    direct = _direct_url(inst, c["direct"])
    _log(f"vm/status machine={mid} region={region or 'auto'} status={s or 'Unknown'} gateway={gateway or 'none'} direct={direct or 'none'}")
    return {
        "machine_id": mid,
        "status": s or "Unknown",
        "gateway_url": gateway,
        "direct_url": direct,
        "region": region or "auto",
        "instance": inst,
        "cached": _load_state(),
    }


@app.get("/vm/gateway")
async def vm_gateway(machine_id: str | None = Query(default=None)):
    c = cfg()
    mid = machine_id or c["machine_id"]
    s = await vm_status(mid)
    return {"machine_id": mid, "gateway_url": s["gateway_url"], "status": s["status"]}


@app.post("/vm/pause")
async def vm_pause(body: PauseBody | None = None):
    c = cfg()
    mid = (body.machine_id if body else None) or c["machine_id"]
    token = c["token"]
    region = c["region"]
    _require(mid, token)
    if not region:
        region = await _detect_region_for_instance(mid, token, "")

    # Use SDK if available, else raw
    _log(f"vm/pause machine={mid} region={region or 'auto'} initiating")
    try:
        from jarvislabs import Client  # type: ignore

        # SDK pause is non-blocking — returns True on accept
        with Client(api_key=token) as client:  # type: ignore
            # Try region-aware pause
            try:
                client.instances.pause(int(mid))  # type: ignore
            except Exception:
                # Fallback: raw for container
                r = await _jl_post("misc/pause", token, region, params={"machine_id": mid})
                if r.status_code not in (200, 201, 202):
                    raise HTTPException(status_code=r.status_code, detail=r.text[:500])
        _save_state({"machine_id": mid, "status": "Pausing"})
        _log(f"vm/pause machine={mid} -> Pausing (SDK)")
        return {"ok": True, "machine_id": mid, "status": "Pausing"}
    except ImportError:
        pass
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"pause failed: {e}")

    # Raw fallback
    r = await _jl_post("misc/pause", token, region, params={"machine_id": mid})
    if r.status_code not in (200, 201, 202):
        # Try vm template variant
        r2 = await _jl_post("templates/vm/pause", token, region, params={"machine_id": mid})
        if r2.status_code not in (200, 201, 202):
            raise HTTPException(status_code=r.status_code, detail=r.text[:800])
    _save_state({"machine_id": mid, "status": "Pausing"})
    _log(f"vm/pause machine={mid} -> Pausing (raw fallback)")
    return {"ok": True, "machine_id": mid, "status": "Pausing"}


@app.post("/vm/resume")
async def vm_resume(body: ResumeBody | None = None):
    c = cfg()
    mid = (body.machine_id if body and body.machine_id else None) or c["machine_id"]
    token = c["token"]
    region = c["region"]
    template = c["template"]
    wait = body.wait if body else True
    timeout_s = body.timeout_s if body and body.timeout_s else POLL_TIMEOUT
    _require(mid, token)
    if not region:
        region = await _detect_region_for_instance(mid, token, "")

    # Self-heal: the configured machine_id may have rotated on a previous resume
    # (JarvisLabs reassigns machine_id + public IP). Adopt the live instance first.
    orig_mid = mid
    if not await fetch_instance(mid, token, region):
        disc = await _discover_instance(token, region, c["instance_name"], c["gpu_type"], exclude_id=mid)
        if disc:
            new_mid, inst = disc
            _log(f"vm/resume machine={mid} -> adopted live machine {new_mid} (rotated)")
            _adopt_instance(new_mid, inst, mid, region)
            mid = new_mid
            region = inst.get("region") or region
    _log(f"vm/resume machine={mid} region={region or 'auto'} wait={wait} timeout={timeout_s}")

    # If already Running, short-circuit
    s = await poll_status(mid, token, region)
    if s and s.lower() == "running":
        inst = await fetch_instance(mid, token, region)
        gw = _instance_to_gateway(inst, region, mid) or c["gateway"]
        direct = _direct_url(inst, c["direct"])
        _save_state({"machine_id": mid, "status": "Running", "gateway_url": gw, "region": region})
        _log(f"vm/resume machine={mid} -> already Running gateway={gw or 'none'}")
        return {"ok": True, "machine_id": mid, "status": "Running", "gateway_url": gw, "direct_url": direct, "resumed": False}

    # If Pausing, wait for Paused first (SDK requires Paused before resume)
    if s and s.lower() == "pausing":
        try:
            await wait_until("Paused", mid, token, region, timeout=120)
        except Exception:
            pass

    # Resume via SDK if available
    resumed_id = mid
    try:
        from jarvislabs import Client  # type: ignore

        with Client(api_key=token) as client:  # type: ignore
            inst = client.instances.resume(int(mid))  # type: ignore
            # resume returns Instance with possibly new machine_id
            resumed_id = str(getattr(inst, "machine_id", mid))
            # Client.resume already polls to Running (600s). If it did, we're done.
            s2 = getattr(inst, "status", None) or await poll_status(resumed_id, token, region)
            if s2 and s2.lower() == "running":
                gw = getattr(inst, "url", None) or _instance_to_gateway(getattr(inst, "__dict__", {}), region, resumed_id) or c["gateway"]
                direct = _direct_url(getattr(inst, "__dict__", {}), c["direct"])
                _save_state({"machine_id": resumed_id, "prev_machine_id": mid, "status": "Running", "gateway_url": gw, "region": region})
                _log(f"vm/resume machine={mid} -> resumed={resumed_id} Running (SDK) gateway={gw or 'none'}")
                return {"ok": True, "machine_id": resumed_id, "status": "Running", "gateway_url": gw, "direct_url": direct, "resumed": True}
    except ImportError:
        pass
    except HTTPException:
        raise
    except Exception as e:
        # Fallback to raw below
        print(f"[resume] SDK failed, falling back to raw: {e}")

    # Raw fallback: POST templates/{template}/resume
    # Need to pass minimal required fields; SDK fills defaults
    for attempt in (0, 1):
        last_exc = None
        for tmpl in [template, "pytorch", "vm"]:
            try:
                r = await _jl_post(f"templates/{tmpl}/resume", token, region, json_body={"machine_id": mid})
                if r.status_code in (200, 201, 202):
                    try:
                        j = r.json()
                        if isinstance(j, dict) and "machine_id" in j:
                            resumed_id = str(j["machine_id"])
                        elif isinstance(j, dict) and "instance" in j and isinstance(j["instance"], dict):
                            resumed_id = str(j["instance"].get("machine_id", mid))
                    except Exception:
                        pass
                    break
                else:
                    last_exc = f"{r.status_code}: {r.text[:500]}"
            except Exception as e:
                last_exc = str(e)
                continue
        else:
            # All templates failed. If the id is invalid, adopt the live instance and retry once.
            invalid = bool(last_exc) and ("invalid machine id" in last_exc.lower() or "404" in last_exc)
            if invalid and attempt == 0:
                disc = await _discover_instance(token, region, c["instance_name"], c["gpu_type"], exclude_id=mid)
                if disc:
                    new_mid, inst = disc
                    _log(f"vm/resume machine={mid} -> resume failed, adopted live machine {new_mid} (retrying)")
                    _adopt_instance(new_mid, inst, mid, region)
                    mid = new_mid
                    region = inst.get("region") or region
                    continue
            raise HTTPException(status_code=502, detail=f"resume failed (all templates): {last_exc}")

    if wait:
        await wait_until("Running", resumed_id, token, region, timeout=timeout_s)
        inst = await fetch_instance(resumed_id, token, region)
        # The machine_id may have rotated again during resume — capture the authoritative one.
        if not inst:
            disc = await _discover_instance(token, region, c["instance_name"], c["gpu_type"])
            if disc:
                new_mid, inst = disc
                if str(new_mid) != str(resumed_id):
                    _log(f"vm/resume machine={resumed_id} -> adopted live machine {new_mid} after resume (rotated)")
                    _adopt_instance(new_mid, inst, resumed_id, region)
                    resumed_id = new_mid
        gw = _instance_to_gateway(inst, region, resumed_id) or c["gateway"]
        direct = _direct_url(inst, c["direct"])
        _save_state({"machine_id": resumed_id, "prev_machine_id": orig_mid, "status": "Running", "gateway_url": gw, "region": region})
        _log(f"vm/resume machine={orig_mid} -> resumed={resumed_id} Running (raw) gateway={gw or 'none'}")
        return {"ok": True, "machine_id": resumed_id, "status": "Running", "gateway_url": gw, "direct_url": direct, "resumed": True}
    else:
        _save_state({"machine_id": resumed_id, "prev_machine_id": orig_mid, "status": "Resuming", "region": region})
        return {"ok": True, "machine_id": resumed_id, "status": "Resuming", "resumed": True}


@app.post("/vm/ensure-running")
async def vm_ensure_running(body: ResumeBody | None = None):
    """
    Idempotent: if Paused -> resume+wait, if Running -> return immediately,
    if Resuming/Creating -> poll. Used by Next.js generate route (blocks).
    If gateway itself is already healthy, bypass control-plane entirely (covers Already Running case).
    """
    c = cfg()
    mid = (body.machine_id if body and body.machine_id else None) or c["machine_id"]
    token = c["token"]
    region = c["region"]
    _require(mid, token)
    _log(f"vm/ensure-running machine={mid} region={region or 'auto'} cached_gateway={c['gateway'] or 'none'} start")
    # Bypass: if gateway /health is already responding AND model is loaded, VM is truly ready.
    # On fresh start the VM is Running but model needs ~150s (from_pretrained + to(cuda)).
    # We wait for model_loaded here so the next /generate doesn't just queue for 150s blind.
    if c["gateway"] and await _gateway_healthy(c["gateway"]):
        vm_ok, loaded, err = await _gateway_model_status(c["gateway"])
        if vm_ok and loaded:
            _save_state({"machine_id": mid, "status": "Running", "gateway_url": c["gateway"]})
            _log(f"vm/ensure-running machine={mid} -> bypass_gateway_healthy")
            return {"ok": True, "machine_id": mid, "status": "Running", "gateway_url": c["gateway"], "action": "bypass_gateway_healthy"}
        if vm_ok and not loaded and not err:
            # VM up but model still loading on fresh start — wait up to 180s
            await _wait_for_model(c["gateway"], timeout=180)
            _save_state({"machine_id": mid, "status": "Running", "gateway_url": c["gateway"]})
            return {"ok": True, "machine_id": mid, "status": "Running", "gateway_url": c["gateway"], "action": "bypass_gateway_healthy_waited_model"}
    if not region:
        region = await _detect_region_for_instance(mid, token, "")
    s = await poll_status(mid, token, region)
    # If control-plane says Unknown but gateway VM is up and model is loaded, treat as Running
    if (not s or s.lower() == "unknown"):
        vm_ok, loaded, _ = await _gateway_model_status(c["gateway"]) if c["gateway"] else (False, False, None)
        if vm_ok and loaded:
            _save_state({"machine_id": mid, "status": "Running", "gateway_url": c["gateway"]})
            return {"ok": True, "machine_id": mid, "status": "Running", "gateway_url": c["gateway"], "action": "bypass_unknown_but_gateway_healthy"}
        # Gateway unhealthy + status unknown — machine_id likely rotated. Discover the live instance.
        disc = await _discover_instance(token, region, c["instance_name"], c["gpu_type"], exclude_id=mid)
        if disc:
            new_mid, inst = disc
            _log(f"vm/ensure-running machine={mid} -> adopted live machine {new_mid} (rotated)")
            _adopt_instance(new_mid, inst, mid, region)
            mid = new_mid
            region = inst.get("region") or region
            s = await poll_status(mid, token, region)
    if s and s.lower() == "running":
        inst = await fetch_instance(mid, token, region)
        gw = _instance_to_gateway(inst, region, mid) or c["gateway"]
        # VM Running but model may still be loading (fresh start) — wait for it
        await _wait_for_model(gw, timeout=180)
        _save_state({"machine_id": mid, "status": "Running", "gateway_url": gw})
        _log(f"vm/ensure-running machine={mid} -> already_running (model waited) gateway={gw or 'none'}")
        return {"ok": True, "machine_id": mid, "status": "Running", "gateway_url": gw, "action": "already_running"}
    if s and s.lower() in ("paused", "stopped"):
        try:
            res = await vm_resume(ResumeBody(machine_id=mid, wait=True, timeout_s=POLL_TIMEOUT))
        except HTTPException as e:
            # Only swallow Already Running if gateway is actually healthy (otherwise VM is still Paused)
            if ("already" in str(e.detail).lower() or "running" in str(e.detail).lower()) and c["gateway"] and await _gateway_healthy(c["gateway"]):
                gw = c["gateway"]
                vm_ok, loaded, _ = await _gateway_model_status(gw)
                if loaded:
                    return {"ok": True, "machine_id": mid, "status": "Running", "gateway_url": gw, "action": "already_running_via_error"}
                await _wait_for_model(gw, timeout=180)
                return {"ok": True, "machine_id": mid, "status": "Running", "gateway_url": gw, "action": "already_running_via_error_waited_model"}
            raise
        # VM is Running but model may still be loading (fresh start ~150s) — wait
        await _wait_for_model(res.get("gateway_url") or c["gateway"], timeout=180)
        res["action"] = "resumed"
        return res
    if s and s.lower() in ("resuming", "creating", "pausing", "restarting"):
        if s.lower() == "pausing":
            await wait_until("Paused", mid, token, region, timeout=120)
            res = await vm_resume(ResumeBody(machine_id=mid, wait=True))
            await _wait_for_model(res.get("gateway_url") or c["gateway"], timeout=180)
            res["action"] = "resumed_after_pausing"
            return res
        await wait_until("Running", mid, token, region, timeout=POLL_TIMEOUT)
        inst = await fetch_instance(mid, token, region)
        gw = _instance_to_gateway(inst, region, mid) or c["gateway"]
        await _wait_for_model(gw, timeout=180)
        _save_state({"machine_id": mid, "status": "Running", "gateway_url": gw})
        return {"ok": True, "machine_id": mid, "status": "Running", "gateway_url": gw, "action": "waited"}
    # Unknown -> try resume, but if it fails with Already Running, swallow
    try:
        res = await vm_resume(ResumeBody(machine_id=mid, wait=True))
        await _wait_for_model(res.get("gateway_url") or c["gateway"], timeout=180)
    except HTTPException as e:
        if "already" in str(e.detail).lower() or "running" in str(e.detail).lower():
            gw = c["gateway"]
            vm_ok, loaded, _ = await _gateway_model_status(gw) if gw else (False, False, None)
            if gw and vm_ok and loaded:
                return {"ok": True, "machine_id": mid, "status": "Running", "gateway_url": gw, "action": "bypass_resume_already_running"}
            if gw and vm_ok:
                await _wait_for_model(gw, timeout=180)
                return {"ok": True, "machine_id": mid, "status": "Running", "gateway_url": gw, "action": "bypass_resume_already_running_waited_model"}
        raise
    res["action"] = "resume_unknown_state"
    return res
