// Use the configured unit's actual systemd state, never infer it from PTP
// replies or the presence of unrelated clock processes.
export function grandmasterState(snapshot, unit, stale = false) {
  if (stale || !unit) return 'unknown';
  const service = snapshot?.services?.find(s => s.id === unit);
  if (!service || service.load === 'not-found') return 'unknown';
  return ({ active: 'running', inactive: 'stopped', failed: 'failed',
    activating: 'starting', deactivating: 'stopping', reloading: 'starting' })[service.active] || 'unknown';
}

export function serviceControls(state, authorized, busy) {
  const enabled = authorized && !busy && !['starting','stopping'].includes(state);
  return { start: enabled && state !== 'running', stop: enabled && !['stopped','failed'].includes(state),
    restart: enabled && ['running','unknown'].includes(state) };
}
