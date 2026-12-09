/**
 * Logging and detection: CloudTrail coverage and integrity, GuardDuty per
 * scope region.
 */

import {
  DescribeTrailsCommand,
  GetTrailStatusCommand,
  type Trail,
} from '@aws-sdk/client-cloudtrail';
import { GetDetectorCommand, ListDetectorsCommand } from '@aws-sdk/client-guardduty';
import { forEachRegion, regionResource, type CloudCheck, type CloudCheckContext } from './types.js';

/** Trails visible from a region, including multi-region trails homed elsewhere. */
function describeTrails(ctx: CloudCheckContext, region: string): Promise<Trail[]> {
  return ctx.memo(`cloudtrail:trails:${region}`, async () => {
    const out = await ctx.call('cloudtrail:DescribeTrails', () =>
      ctx.clients.cloudTrail(region).send(new DescribeTrailsCommand({ includeShadowTrails: true })),
    );
    return out.trailList ?? [];
  });
}

export const cloudTrailMultiRegionCheck: CloudCheck = {
  id: 'aws.cloudtrail.no-multi-region-trail',
  title: 'No multi-region CloudTrail trail is logging',
  severity: 'high',
  controls: ['CIS-AWS-3.1', 'SOC2-CC7.2'],
  requiredActions: ['cloudtrail:DescribeTrails', 'cloudtrail:GetTrailStatus'],
  async run(ctx, report) {
    const trails = (await describeTrails(ctx, ctx.homeRegion)).filter(
      (t) => t.IsMultiRegionTrail && t.TrailARN,
    );
    for (const trail of trails) {
      const status = await ctx.call('cloudtrail:GetTrailStatus', () =>
        ctx.clients
          .cloudTrail(trail.HomeRegion ?? ctx.homeRegion)
          .send(new GetTrailStatusCommand({ Name: trail.TrailARN })),
      );
      if (status.IsLogging) return;
    }
    report.finding({
      region: null,
      resource: `arn:${ctx.partition}:cloudtrail::${ctx.accountId}:account`,
      title: `Account ${ctx.accountId} has no logging multi-region CloudTrail trail`,
      description:
        (trails.length === 0
          ? 'No multi-region trail exists. '
          : `${trails.length} multi-region trail(s) exist but none is logging. `) +
        'API activity in regions without a trail is not recorded, so an intrusion leaves no audit record. ' +
        'Fix: CloudTrail > Trails > Create trail with "Enable for all accounts/regions", or `aws cloudtrail create-trail --is-multi-region-trail --enable-log-file-validation ...` followed by `aws cloudtrail start-logging`.',
    });
  },
};

export const cloudTrailValidationCheck: CloudCheck = {
  id: 'aws.cloudtrail.log-validation-off',
  title: 'CloudTrail log file validation is off',
  severity: 'high',
  controls: ['CIS-AWS-3.2', 'SOC2-CC7.2'],
  requiredActions: ['cloudtrail:DescribeTrails'],
  async run(ctx, report) {
    const seen = new Set<string>();
    const scoped = new Set(ctx.regions);
    // The home region is always read so multi-region trails are seen even when
    // it is not a scope region.
    const regions = [...new Set([ctx.homeRegion, ...ctx.regions])];
    await forEachRegion({ ...ctx, regions }, report, async (region) => {
      for (const trail of await describeTrails(ctx, region)) {
        if (!trail.TrailARN) continue;
        // A multi-region trail is visible from every region, so every run sees
        // it: account-wide scope. A single-region trail is returned only by
        // its own region, so it is judged (and swept) only as part of that
        // region, and only when that region is in scope.
        const multi = trail.IsMultiRegionTrail === true;
        if (!multi && (!scoped.has(region) || (trail.HomeRegion ?? region) !== region)) continue;
        if (seen.has(trail.TrailARN)) continue;
        seen.add(trail.TrailARN);
        if (trail.LogFileValidationEnabled) continue;
        report.finding({
          region: multi ? null : region,
          resource: trail.TrailARN,
          title: `CloudTrail trail ${trail.Name ?? trail.TrailARN} has log file validation off`,
          description:
            `Trail ${trail.Name ?? trail.TrailARN} (home region ${trail.HomeRegion ?? 'unknown'}) writes logs without digest files, so edited or deleted log files cannot be detected. ` +
            `Fix: \`aws cloudtrail update-trail --name ${trail.TrailARN} --enable-log-file-validation\`.`,
        });
      }
    });
  },
};

export const guardDutyCheck: CloudCheck = {
  id: 'aws.guardduty.disabled',
  title: 'GuardDuty is not enabled in a scoped region',
  severity: 'medium',
  controls: ['SOC2-CC7.2'],
  cisNotApplicable: 'CIS AWS Foundations v3.0 has no GuardDuty requirement.',
  requiredActions: ['guardduty:ListDetectors', 'guardduty:GetDetector'],
  async run(ctx, report) {
    await forEachRegion(ctx, report, async (region) => {
      const gd = ctx.clients.guardDuty(region);
      const out = await ctx.call('guardduty:ListDetectors', () =>
        gd.send(new ListDetectorsCommand({})),
      );
      const ids = out.DetectorIds ?? [];
      for (const id of ids) {
        const det = await ctx.call('guardduty:GetDetector', () =>
          gd.send(new GetDetectorCommand({ DetectorId: id })),
        );
        if (det.Status === 'ENABLED') return;
      }
      report.finding({
        region,
        resource: regionResource(ctx, region),
        title: `GuardDuty is not enabled in ${region}`,
        description:
          (ids.length === 0
            ? `No GuardDuty detector exists in ${region}. `
            : `The GuardDuty detector in ${region} is suspended. `) +
          'Threat detection (credential misuse, crypto mining, known-bad IPs) is off there. ' +
          `Fix: \`aws guardduty create-detector --enable --region ${region}\`, or enable it from the GuardDuty console (it is billed by volume).`,
      });
    });
  },
};

export const LOGGING_CHECKS: CloudCheck[] = [
  cloudTrailMultiRegionCheck,
  cloudTrailValidationCheck,
  guardDutyCheck,
];
