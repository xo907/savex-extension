// Clears SaveX activity history and logs without purging downloaded files on disk
// or wiping the duplicate hash index (`files`) or user settings.
export async function clearAllHistory({ db, getJobs, setJobs, getHunt, setHunt, removeStorage, clearProblems }) {
  await db.clear('posts');

  const queue = await db.getAll('queue');
  let queueCleared = 0;
  for (const item of queue) {
    if (item.state !== 'active' && item.state !== 'pending') {
      await db.del('queue', item.key);
      queueCleared++;
    }
  }

  const jobs = await getJobs();
  const keptJobs = jobs.filter(j => j.state === 'running' || j.state === 'queued');
  await setJobs(keptJobs);

  clearProblems?.();
  await removeStorage(['stats', 'leads', 'problems']);

  const hunt = await getHunt();
  const huntPatch = {
    round: 0,
    totals: { rounds: 0, seen: 0, fresh: 0, matches: 0 },
    usage: { day: '', ms: 0 },
    lastRound: null,
    lastStep: null,
  };
  if (hunt?.phase !== 'scanning' && hunt?.phase !== 'between') huntPatch.note = null;
  await setHunt(huntPatch);

  return { ok: true, queueCleared, jobsCleared: jobs.length - keptJobs.length };
}
