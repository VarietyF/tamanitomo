const schedules = {
  pulse: '*/15 * * * *',
  autonomy: '12,42 * * * *',
  daily: '0 4 * * *',
  weekly: '0 22 * * 0',
  monthly: '0 9 1 * *',
  story: '40 9 * * *',
  hygiene: '30 21 * * 0',
  timeline: '3-59/15 * * * *',
  timeline_cleanup: '8-59/15 * * * *',
  watch: '27 * * * *',
  dispatch: '*/5 * * * *',
  sensors: '6-59/15 * * * *',
  meters: '4-59/15 * * * *',
  quiet: '40 4 * * 1',
  vault: '14,29,44,59 * * * *',
  window: '20 10,20 * * *',
  checkin: '5-59/10 * * * *',
};

function at(minutes) {
  const local = (minutes + 1440) % 1440;
  return (local % 60) + ' ' + Math.floor(local / 60) + ' * * *';
}

export function quietSchedules(policy) {
  return {
    wake: at(policy.quiet_end),
    winddown: at(policy.quiet_start - 20),
    rollover: at(policy.quiet_end - 90),
  };
}

export function defaultSchedules(policy) {
  return { ...schedules, ...quietSchedules(policy) };
}
