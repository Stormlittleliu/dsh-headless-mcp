import { lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

const WAIT=30000,MAX_Q=256,RETRY_AFTER_MS=1000,FOLD=process.platform==="win32"||process.platform==="darwin";
const PERMS = new Set(["read-only", "workspace-write", "danger-full-access"]);
function bad(msg="Invalid options.",code="WORKSPACE_ARGUMENT_INVALID"){const e=new Error(msg);e.code=code;return e;}
const fail=(code,msg,conflict)=>Object.assign(bad(msg,code),conflict?{conflict}:{});
const pathBad=(msg="Invalid path.")=>bad(msg,"WORKSPACE_PATH_INVALID");
const aborted=()=>Object.assign(fail("WORKSPACE_ABORTED","Aborted."),{name:"AbortError"});
const cf=(holderId,resource,reason,holderRunId=null,retryAfterMs=RETRY_AFTER_MS)=>({
  holderId:holderId??null,
  holderRunId:holderRunId??null,
  resource:typeof resource==="string"?resource:"workspace",
  reason,
  retryAfterMs:retryAfterMs===null?null:retryAfterMs,
});
const pk=(value)=>{const key=path.normalize(value).normalize("NFC");return FOLD?key.toLowerCase():key;};
function wk(parent,child){
  if(parent===child)return true;
  const rel=path.relative(parent,child);
  return rel!==""&&rel!==".."&&!rel.startsWith(`..${path.sep}`)&&!path.isAbsolute(rel);
}
const win=(parent,child)=>wk(pk(parent),pk(child));
const quarantineHit=(entry,cwd,sid)=>(sid!==null&&(entry.sid===sid||entry.obs.has(sid)))||win(entry.cwd,cwd)||win(cwd,entry.cwd);
function ov(a,b){
  const x=pk(a.path),y=pk(b.path);
  if(a.type==="dir"&&b.type==="dir")return wk(x,y)||wk(y,x);
  if(a.type==="file"&&b.type==="file")return x===y;
  return wk(a.type==="dir"?x:y,a.type==="dir"?y:x);
}
function overlap(a,b,shared){
  if(shared)return null;
  for(const one of a)for(const two of b)if(ov(one,two))return two.path;
  return null;
}

function rel(value, allowDot) {
  if (typeof value !== "string" || !value || value.includes("\0")) throw bad();
  if (path.isAbsolute(value) || path.win32.isAbsolute(value)) throw pathBad();
  const parts = value.replaceAll("\\", "/").split("/");
  if (parts.includes("..") || (process.platform === "win32" && value.includes(":"))) throw pathBad();
  const normalized = path.normalize(parts.filter(Boolean).join(path.sep));
  if (!allowDot && (!normalized || normalized === ".")) throw pathBad();
  if (allowDot && !normalized) return ".";
  if (normalized === ".." || normalized.startsWith(`..${path.sep}`)) throw pathBad();
  return normalized;
}

function rootOf(value) {
  if (typeof value !== "string" || !value || value.includes("\0") || !path.isAbsolute(value)) throw pathBad();
  let info;
  try { info = statSync(value); } catch { throw pathBad(); }
  if (!info.isDirectory()) throw pathBad();
  try { return path.normalize(realpathSync.native(value)); } catch { throw pathBad(); }
}

function exists(value) {
  let cur = path.normalize(value);
  const suf = [];
  for (;;) {
    try { lstatSync(cur); return {cur, suf}; } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw pathBad();
      const parent = path.dirname(cur);
      if (parent === cur) throw pathBad();
      suf.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

function canon(root, relative, kind) {
  const abs = path.resolve(root, relative);
  if (!win(root, abs)) throw pathBad();
  const existing = exists(abs);
  let base, info;
  try { base = path.normalize(realpathSync.native(existing.cur)); info = statSync(base); }
  catch { throw pathBad(); }
  if (!win(root, base)) throw pathBad();
  if (existing.suf.length) {
    if (!info.isDirectory()) throw pathBad();
    const result = path.normalize(path.join(base, ...existing.suf));
    if (!win(root, result)) throw pathBad();
    return result;
  }
  if (kind === "file" ? !info.isFile() : !info.isDirectory()) throw pathBad();
  return base;
}

function opts(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw bad();
  const cwd = rootOf(input.cwd);
  const perm = input.permission ?? "workspace-write";
  if (!PERMS.has(perm)) throw bad();
  const verify = input.verify ?? false;
  if (typeof verify !== "boolean") throw bad();
  const sid = input.sessionId ?? null;
  if (sid !== null && (typeof sid !== "string" || !sid || sid.includes("\0"))) throw bad();
  let waitMs = input.waitMs ?? WAIT;
  if (!Number.isFinite(waitMs) || waitMs < 0) throw bad();
  waitMs = Math.floor(waitMs);
  const signal = input.signal ?? null;
  if (signal !== null && (typeof signal !== "object" || typeof signal.aborted !== "boolean" ||
      typeof signal.addEventListener !== "function" || typeof signal.removeEventListener !== "function")) throw bad();
  if (signal?.aborted) throw aborted();

  let files = [];
  if (input.writeFiles !== undefined) {
    if (!Array.isArray(input.writeFiles) || input.writeFiles.length > 1024) throw bad();
    files = [...new Set(input.writeFiles.map((file) => rel(file, false)))];
  }
  const lockDir = input.lockDir === undefined ? null : rel(input.lockDir, true);
  if (lockDir !== null && !files.length) throw bad();

  let res, mode = "write";
  if (perm === "read-only" && !verify) {
    res = [{type: "dir", path: cwd}];
    mode = "read";
  } else if (perm === "danger-full-access" || verify || !files.length) {
    res = [{type: "dir", path: cwd}];
  } else if (lockDir !== null) {
    const dir = canon(cwd, lockDir, "dir");
    const writes = files.map((file) => canon(cwd, file, "file"));
    if (writes.some((file) => !win(dir, file))) throw pathBad();
    res = [{type: "dir", path: dir}];
  } else {
    res = files.map((file) => ({type: "file", path: canon(cwd, file, "file")}));
  }
  return {cwd, sid, waitMs, signal, res, mode};
}

const reasonOf = (details) => details && typeof details === "object" &&
  typeof details.reason === "string" && /^[\w.:-]{1,64}$/.test(details.reason) ? details.reason : "quarantined";

export function createLockManager() {
  const A = new Map(), Q = [], X = [];
  let next = 1;

  function remove(w) {
    const index = Q.indexOf(w);
    if (index !== -1) Q.splice(index, 1);
    if (w.timer !== null) { clearTimeout(w.timer); w.timer = null; }
    if (w.signal && w.onAbort) w.signal.removeEventListener("abort", w.onAbort);
  }
  function settle(w, error, lease) {
    if (w.settled) return;
    w.settled = true;
    remove(w);
    if (error) w.reject(error); else w.resolve(lease);
  }
  function block(w, index) {
    for (const h of A.values()) {
      if (w.sid !== null && (h.sid === w.sid || h.obs.has(w.sid))) {
        return { holderId: h.id, holderRunId: h.runId, resource: w.res[0].path, reason: "session" };
      }
      if (h.mode === "read" && w.mode === "read") continue;
      const resource = overlap(h.res, w.res, false);
      if (resource) return { holderId: h.id, holderRunId: h.runId, resource, reason: "active" };
    }
    for (let at = 0; at < index; at += 1) {
      const e = Q[at];
      if (!e || e.settled) continue;
      if (e.sid !== null && e.sid === w.sid) {
        return { holderId: e.id, holderRunId: e.runId, resource: w.res[0].path, reason: "session" };
      }
      const resource = overlap(e.res, w.res, e.mode === "read" && w.mode === "read");
      if (resource) return { holderId: e.id, holderRunId: e.runId, resource, reason: "queued" };
    }
    return null;
  }
  function timeout(w, reschedule = true) {
    if (w.settled) return;
    const index = Q.indexOf(w);
    const h = block(w, index === -1 ? Q.length : index);
    const conflict = h ? cf(h.holderId, h.resource, h.reason, h.holderRunId) : cf(null, w.res[0].path, "wait-timeout");
    settle(w, fail("WORKSPACE_WAIT_TIMEOUT", "Wait timed out.", conflict), null);
    if (reschedule) schedule();
  }
  function abort(w) {
    if (w.settled) return;
    const h = block(w, Q.indexOf(w));
    const conflict = h ? cf(h.holderId, h.resource, h.reason, h.holderRunId) : cf(null, w.res[0].path, "aborted");
    settle(w, Object.assign(aborted(), { conflict }), null);
    schedule();
  }
  function grant(w) {
    if (w.deadline > w.start && performance.now() >= w.deadline) return timeout(w, false);
    const r = { id: w.id, cwd: w.cwd, sid: w.sid, obs: new Set(), res: w.res, runId: null,
      mode: w.mode, released: false, quarantined: false };
    A.set(r.id, r);
    w.settled = true;
    remove(w);
    w.resolve({
      id: r.id, cwd: r.cwd,
      waitedMs: Math.ceil(Math.max(0, performance.now() - w.start)),
      setRunId(id) { r.runId = typeof id === "string" && id ? id : null; },
      observeSession(id) { if (typeof id === "string" && id) r.obs.add(id); },
      release() {
        if (r.released) return;
        r.released = true;
        A.delete(r.id);
        schedule();
      },
      quarantine(details) {
        if (r.quarantined) return;
        r.quarantined = true;
        r.released = true;
        A.delete(r.id);
        const reason = reasonOf(details);
        const entry = { cwd: r.cwd, sid: r.sid, obs: r.obs, holderId: r.id, holderRunId: r.runId, reason };
        X.push(entry);
        for (const w of [...Q]) {
          if (!quarantineHit(entry, w.cwd, w.sid)) continue;
          settle(w, fail("WORKSPACE_QUARANTINED", "Quarantined.",
            cf(entry.holderId, entry.cwd, reason, entry.holderRunId, null)), null);
        }
        schedule();
      },
    });
  }
  function armDeadline(w) {
    const delay = Math.max(0, Math.min(w.deadline - performance.now(), 2 ** 31 - 1));
    w.timer = setTimeout(() => {
      w.timer = null;
      if (w.settled) return;
      if (performance.now() < w.deadline) { armDeadline(w); return; }
      timeout(w);
    }, delay);
  }
  function schedule() {
    let granted = true;
    while (granted) {
      granted = false;
      for (let index = 0; index < Q.length; index += 1) {
        const w = Q[index];
        if (w.settled) continue;
        if (performance.now() >= w.deadline) {
          timeout(w, false);
          granted = true;
          break;
        }
        if (block(w, index)) continue;
        grant(w);
        granted = true;
        break;
      }
    }
  }

  async function acquire(input) {
    const start = performance.now(), o = opts(input);
    for (const e of X) {
      if (quarantineHit(e, o.cwd, o.sid)) {
        throw fail("WORKSPACE_QUARANTINED", "Quarantined.", cf(e.holderId, e.cwd, e.reason, e.holderRunId, null));
      }
    }
    const w = { id: `lock-${next++}`, cwd: o.cwd, sid: o.sid, res: o.res,
      mode: o.mode, start, deadline: start + o.waitMs, signal: o.signal,
      timer: null, onAbort: null, settled: false, resolve: null, reject: null };
    const promise = new Promise((ok, no) => { w.resolve = ok; w.reject = no; });
    const h = block(w, Q.length);
    if (!h) {
      grant(w);
    } else if (o.waitMs === 0) {
      throw fail("WORKSPACE_BUSY", "Busy.", cf(h.holderId, h.resource, h.reason, h.holderRunId));
    } else if (Q.length >= MAX_Q) {
      throw fail("WORKSPACE_QUEUE_FULL", "Queue full.", cf(h.holderId, h.resource, h.reason, h.holderRunId));
    } else {
      Q.push(w);
      if (o.signal) {
        w.onAbort = () => abort(w);
        o.signal.addEventListener("abort", w.onAbort, { once: true });
      }
      armDeadline(w);
      if (o.signal?.aborted) abort(w); else schedule();
    }
    return promise;
  }
  return { acquire };
}
