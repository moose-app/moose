import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface Job {
  needs?: string[];
  if?: string;
  with?: { ref?: string };
  uses?: string;
  permissions?: { packages?: string };
  steps?: { uses?: string; with?: { ref?: string } }[];
}

const dir = new URL('../.github/workflows/', import.meta.url);
const jobs = (file: string) => parse(readFileSync(new URL(file, dir), 'utf8')).jobs as Record<string, Job>;
const checkoutRefs = (job: Job) =>
  (job.steps ?? []).filter((s) => s.uses?.startsWith('actions/checkout@')).map((s) => s.with?.ref);

describe('publish gate', () => {
  it('pushes an image only after ci.yml passed on the commit it builds', () => {
    let publishing = 0;
    for (const file of readdirSync(dir)) {
      const all = jobs(file);
      for (const [name, job] of Object.entries(all)) {
        if (job.permissions?.packages !== 'write') continue;
        publishing++;
        expect(job.needs, `${file} ${name}`).toContain('ci');
        expect(all.ci?.uses, file).toBe('./.github/workflows/ci.yml');
        // No condition that would build although ci failed.
        expect(job.if ?? '', `${file} ${name}`).not.toMatch(/always\(|failure\(|cancelled\(/);
        expect(all.ci?.with?.ref, file).toBe(checkoutRefs(job)[0]);
        // The first checkout is this repository's; review-runner's second one is the engine.
        expect(checkoutRefs(job)[0], `${file} ${name}`).toMatch(/^\$\{\{ needs\.\w+\.outputs\.sha \}\}$/);
      }
    }
    expect(publishing).toBe(5);
  });

  it('checks the commit its caller names in every ci.yml job', () => {
    for (const [name, job] of Object.entries(jobs('ci.yml'))) {
      for (const ref of checkoutRefs(job)) expect(ref, name).toBe('${{ inputs.ref }}');
      if (job.uses) expect(job.with?.ref, name).toBe('${{ inputs.ref }}');
    }
  });
});
