/**
 * KMS: customer-managed symmetric keys without automatic rotation, per scope
 * region. Reads key metadata only; nothing here can use a key.
 */

import {
  DescribeKeyCommand,
  GetKeyRotationStatusCommand,
  ListKeysCommand,
} from '@aws-sdk/client-kms';
import {
  CloudTruncatedError,
  MAX_ITEMS_PER_REGION,
  forEachRegion,
  type CloudCheck,
} from './types.js';

export const kmsRotationCheck: CloudCheck = {
  id: 'aws.kms.key-rotation-off',
  title: 'Customer-managed KMS key without automatic rotation',
  severity: 'medium',
  controls: ['CIS-AWS-3.6', 'SOC2-CC6.1'],
  requiredActions: ['kms:ListKeys', 'kms:DescribeKey', 'kms:GetKeyRotationStatus'],
  async run(ctx, report) {
    await forEachRegion(ctx, report, async (region) => {
      const kms = ctx.clients.kms(region);
      const keyIds: string[] = [];
      let marker: string | undefined;
      do {
        const out = await ctx.call('kms:ListKeys', () =>
          kms.send(new ListKeysCommand({ Marker: marker, Limit: 1000 })),
        );
        for (const k of out.Keys ?? []) if (k.KeyId) keyIds.push(k.KeyId);
        marker = out.Truncated ? out.NextMarker : undefined;
      } while (marker);
      if (keyIds.length > MAX_ITEMS_PER_REGION) {
        report.problem(new CloudTruncatedError('KMS keys'), region);
        keyIds.length = MAX_ITEMS_PER_REGION;
      }

      for (const keyId of keyIds) {
        if (ctx.signal?.aborted) return;
        const meta = (
          await ctx.call('kms:DescribeKey', () =>
            kms.send(new DescribeKeyCommand({ KeyId: keyId })),
          )
        ).KeyMetadata;
        // Rotation applies to customer-managed, enabled, symmetric keys with
        // KMS-generated material only; AWS-managed keys rotate themselves.
        if (
          !meta ||
          meta.KeyManager !== 'CUSTOMER' ||
          meta.KeyState !== 'Enabled' ||
          meta.KeySpec !== 'SYMMETRIC_DEFAULT' ||
          meta.Origin !== 'AWS_KMS'
        ) {
          continue;
        }
        const rotation = await ctx.call('kms:GetKeyRotationStatus', () =>
          kms.send(new GetKeyRotationStatusCommand({ KeyId: keyId })),
        );
        if (rotation.KeyRotationEnabled) continue;
        report.finding({
          region,
          resource: meta.Arn ?? `arn:${ctx.partition}:kms:${region}:${ctx.accountId}:key/${keyId}`,
          title: `KMS key ${keyId} (${region}) has automatic rotation off`,
          description:
            `Customer-managed symmetric key ${keyId} in ${region} never rotates its key material. ` +
            `Fix: \`aws kms enable-key-rotation --key-id ${keyId} --region ${region}\` (old material stays available for decryption).`,
        });
      }
    });
  },
};

export const KMS_CHECKS: CloudCheck[] = [kmsRotationCheck];
