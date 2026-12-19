/**
 * Public contract of serviceActivity, the one word `phm daemon status`,
 * `phm worker status`, onboarding and state recovery report for a background
 * service: only a proven process is `running`.
 */
import { describe, expect, it } from 'vitest';
import { serviceActivity, type ServiceActivityInput } from '../src/core/daemon/service-activity.js';

const STATES = ['running', 'queued', 'ready', 'disabled', 'stopped', 'unknown', undefined] as const;
const SPECS = ['launchd', 'systemd', 'schtasks'];

describe('serviceActivity', () => {
  it('reports running whenever the process is proven live, whatever the scheduler says', () => {
    for (const platformSpec of SPECS) for (const runtimeState of STATES) {
      expect(serviceActivity({ running: true, runtimeState, platformSpec })).toBe('running');
    }
  });

  it('does not take a Task Scheduler Running or Queued state as proof of a live daemon', () => {
    expect(serviceActivity({ running: false, runtimeState: 'running', platformSpec: 'schtasks' })).toBe('scheduler-active-unverified');
    expect(serviceActivity({ running: false, runtimeState: 'queued', platformSpec: 'schtasks' })).toBe('scheduler-active-unverified');
  });

  it('keeps the unverified word to Task Scheduler: other platforms without a process are inactive', () => {
    for (const platformSpec of ['launchd', 'systemd', '']) for (const runtimeState of ['running', 'queued'] as const) {
      expect(serviceActivity({ running: false, runtimeState, platformSpec })).toBe('inactive');
    }
  });

  it('says unknown when the runtime state could not be read, on every platform', () => {
    for (const platformSpec of SPECS) {
      expect(serviceActivity({ running: false, runtimeState: 'unknown', platformSpec })).toBe('unknown');
    }
  });

  it('reports a ready, disabled, stopped or unreported service as inactive', () => {
    for (const platformSpec of SPECS) for (const runtimeState of ['ready', 'disabled', 'stopped', undefined] as const) {
      const status: ServiceActivityInput = { running: false, runtimeState, platformSpec };
      expect(serviceActivity(status)).toBe('inactive');
    }
  });
});
