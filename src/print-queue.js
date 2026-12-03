export function createQueue({now = Date.now, id, maxActive = 20, maxRecords = 200, onlineMs = 15000, queuedMs = 60000, claimedMs = 120000, retainMs = 900000} = {}) {
  const jobs = new Map();
  let heartbeat = null;
  const active = j => j.state === "queued" || j.state === "claimed";
  const transition = (j, state, detail = "") => {
    j.state = state; j.detail = detail; j.updatedAt = now();
    if (!active(j)) delete j.payload;
    return j;
  };
  function sweep() {
    const t = now();
    for (const [key, j] of jobs) {
      if (j.state === "queued" && t - j.updatedAt >= queuedMs) transition(j, "expired", "The printer did not claim this job; nothing was sent.");
      if (j.state === "claimed" && t - j.updatedAt >= claimedMs) transition(j, "uncertain", "Printer acknowledgment was lost. Check the printer before requesting another label.");
      if (!active(j) && t - j.updatedAt >= retainMs) jobs.delete(key);
    }
  }
  function online() { return heartbeat !== null && now() - heartbeat < onlineMs; }
  function find(owner, requestId) {
    sweep();
    return [...jobs.values()].find(j => j.owner === owner && j.requestId === requestId);
  }
  function enqueue(owner, requestId, payload) {
    const existing = find(owner, requestId);
    if (existing) return existing;
    if (!online()) throw Object.assign(new Error("SHIPPING-PC print service is offline. No label was queued."), {status: 503});
    if ([...jobs.values()].filter(active).length >= maxActive || jobs.size >= maxRecords) throw Object.assign(new Error("Print queue is busy. No label was queued."), {status: 429});
    const job = {id:id(), owner, requestId, payload, state:"queued", detail:"", createdAt:now(), updatedAt:now()};
    jobs.set(job.id, job);
    return job;
  }
  function claim() {
    sweep(); heartbeat = now();
    // Only one local printer job may be in flight at a time.
    if ([...jobs.values()].some(j => j.state === "claimed")) return null;
    const job = [...jobs.values()].find(j => j.state === "queued");
    if (!job) return null;
    transition(job, "claimed");
    return {id:job.id, ...job.payload};
  }
  function finish(jobId, ok, detail) {
    sweep(); heartbeat = now();
    const job = jobs.get(jobId);
    if (!job) return null;
    if (job.state === "claimed" || job.state === "uncertain") transition(job, ok ? "submitted" : "failed", detail);
    return job;
  }
  function status(owner, jobId) { sweep(); const job=jobs.get(jobId); return job?.owner===owner ? job : null; }
  return {online, find, enqueue, claim, finish, status, sweep};
}
