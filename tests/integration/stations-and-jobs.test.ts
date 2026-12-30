import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from '../../src/db/client.ts';
import { jobs, stations } from '../../src/db/index.ts';
import {
  createStation,
  deleteStation,
  listStations,
} from '../../src/services/station/stations.service.ts';
import {
  createJob,
  deleteJob,
  getJobStations,
  listJobs,
  updateJob,
} from '../../src/services/job/jobs.service.ts';
import { createTestFixture } from './helpers.ts';

const testActor = {
  userId: '00000000-0000-4000-8000-000000000001',
  name: 'Station Test Runner',
};

describe('Stations & Job Linkage (DB integration)', () => {
  it('returns stationIds on jobs, blocks deleting in-use stations, and allows delete after unlink', async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    let stationId: string | null = null;
    let jobId: string | null = null;

    try {
      // 1. Create a station
      const createdStation = await createStation(
        { name: `Test Station ${suffix}` },
        testActor,
      );
      stationId = createdStation.id;
      assert.equal(createdStation.name, `Test Station ${suffix}`);

      const listedStations = await listStations(1, 50, suffix);
      assert.ok(
        listedStations.items.some((s) => s.id === stationId),
        'Created station should appear in listStations',
      );

      // 2. Create a job linked to that station
      const createdJob = await createJob(
        { name: `Test Job ${suffix}`, stationIds: [stationId] },
        testActor,
      );
      jobId = createdJob.id;
      assert.deepEqual(
        createdJob.stationIds,
        [stationId],
        'createJob should return linked stationIds',
      );

      const listedJobs = await listJobs(1, 50, suffix);
      const foundJob = listedJobs.items.find((j) => j.id === jobId);
      assert.ok(foundJob, 'Created job should appear in listJobs');
      assert.deepEqual(
        foundJob.stationIds,
        [stationId],
        'listJobs should return linked stationIds',
      );

      // 3. getJobStations resolves linked station
      const jobStations = await getJobStations([jobId]);
      assert.deepEqual(jobStations, [
        { id: stationId, name: `Test Station ${suffix}` },
      ]);

      // 4. Deleting a station still referenced by a job must fail with 409 STATION_IN_USE
      await assert.rejects(
        () => deleteStation(stationId!, testActor),
        (err: unknown) =>
          typeof err === 'object' &&
          err !== null &&
          (err as { statusCode?: number }).statusCode === 409 &&
          (err as { errorCode?: string }).errorCode === 'STATION_IN_USE',
      );

      // 5. Unlink station from job and confirm delete succeeds
      const updatedJob = await updateJob(jobId, { stationIds: [] }, testActor);
      assert.deepEqual(updatedJob.stationIds, []);

      await deleteStation(stationId, testActor);
      const [afterDelete] = await db
        .select({ id: stations.id })
        .from(stations)
        .where(eq(stations.id, stationId));
      assert.equal(afterDelete, undefined, 'Station should be deleted');
      stationId = null;

      await deleteJob(jobId, testActor);
      const [jobAfterDelete] = await db
        .select({ id: jobs.id })
        .from(jobs)
        .where(eq(jobs.id, jobId));
      assert.equal(jobAfterDelete, undefined, 'Job should be deleted');
      jobId = null;
    } finally {
      if (jobId) {
        await db.delete(jobs).where(eq(jobs.id, jobId));
      }
      if (stationId) {
        await db.delete(stations).where(eq(stations.id, stationId));
      }
    }
  });

  it('blocks deleting a station still assigned to an employee', async () => {
    const fx = await createTestFixture();
    try {
      await assert.rejects(
        () => deleteStation(fx.stationAId, testActor),
        (err: unknown) =>
          typeof err === 'object' &&
          err !== null &&
          (err as { statusCode?: number }).statusCode === 409 &&
          (err as { errorCode?: string }).errorCode === 'STATION_IN_USE',
      );
    } finally {
      await fx.cleanup();
    }
  });
});
