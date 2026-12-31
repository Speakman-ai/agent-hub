# Encrypt the root volume of a running Hub instance

Terraform creates Hub instances with an encrypted root volume. It leaves an
existing unencrypted one alone (`ignore_changes` on `aws_instance.app`), because
the only change it could plan is a replacement of the instance. This moves the
running instance to an encrypted copy of its root volume and keeps the instance.

An operator does this in a maintenance window. The Hub is down from step 2 until
step 5. If the instance has no Elastic IP, its public IP changes; the load
balancer finds it by instance id, but anything that uses the IP directly has to
be updated.

Set `REGION` and `INSTANCE` first. `terraform output -raw instance_id` prints the
instance id.

## 1. Check whether it is needed

```bash
ROOT_DEV=$(aws ec2 describe-instances --region "$REGION" --instance-ids "$INSTANCE" \
  --query 'Reservations[0].Instances[0].RootDeviceName' --output text)
OLD=$(aws ec2 describe-instances --region "$REGION" --instance-ids "$INSTANCE" \
  --query "Reservations[0].Instances[0].BlockDeviceMappings[?DeviceName=='$ROOT_DEV'].Ebs.VolumeId" --output text)
aws ec2 describe-volumes --region "$REGION" --volume-ids "$OLD" \
  --query 'Volumes[0].[Encrypted,AvailabilityZone,VolumeType,Size,Iops,Throughput]' --output text
```

If the first value is `True`, there is nothing to do.

## 2. Stop the instance and snapshot the volume

Stopping first means the copy misses no writes.

```bash
aws ec2 stop-instances --region "$REGION" --instance-ids "$INSTANCE"
aws ec2 wait instance-stopped --region "$REGION" --instance-ids "$INSTANCE"
SNAP=$(aws ec2 create-snapshot --region "$REGION" --volume-id "$OLD" \
  --description "Hub root before encryption" --query SnapshotId --output text)
aws ec2 wait snapshot-completed --region "$REGION" --snapshot-ids "$SNAP"
```

## 3. Make an encrypted volume from it

Use the zone, type, IOPS and throughput printed in step 1. Without `--kms-key-id`
this uses the account's default EBS key; with another key, the instance's starter
needs rights to that key.

```bash
ENC_SNAP=$(aws ec2 copy-snapshot --region "$REGION" --source-region "$REGION" \
  --source-snapshot-id "$SNAP" --encrypted --query SnapshotId --output text)
aws ec2 wait snapshot-completed --region "$REGION" --snapshot-ids "$ENC_SNAP"
NEW=$(aws ec2 create-volume --region "$REGION" --snapshot-id "$ENC_SNAP" \
  --availability-zone "$AZ" --volume-type "$TYPE" --iops "$IOPS" --throughput "$THROUGHPUT" \
  --query VolumeId --output text)
aws ec2 wait volume-available --region "$REGION" --volume-ids "$NEW"
```

Leave out `--iops` and `--throughput` for a volume type that does not take them.

## 4. Swap the root volume

Touch only the root device. The data volume on `/dev/sdf` stays attached.

```bash
aws ec2 detach-volume --region "$REGION" --volume-id "$OLD"
aws ec2 wait volume-available --region "$REGION" --volume-ids "$OLD"
aws ec2 attach-volume --region "$REGION" --volume-id "$NEW" --instance-id "$INSTANCE" --device "$ROOT_DEV"
aws ec2 wait volume-in-use --region "$REGION" --volume-ids "$NEW"
aws ec2 modify-instance-attribute --region "$REGION" --instance-id "$INSTANCE" \
  --block-device-mappings "[{\"DeviceName\":\"$ROOT_DEV\",\"Ebs\":{\"DeleteOnTermination\":true}}]"
```

## 5. Start and check

```bash
aws ec2 start-instances --region "$REGION" --instance-ids "$INSTANCE"
aws ec2 wait instance-status-ok --region "$REGION" --instance-ids "$INSTANCE"
```

Check that the Hub answers `/api/health`, then run a Terraform plan: it must show
no replacement of `aws_instance.app`. Step 1 now prints `True`.

**To go back:** stop the instance, detach `$NEW`, attach `$OLD` at `$ROOT_DEV`,
start it.

## 6. Clean up

After a few days without trouble, delete `$OLD`, `$SNAP` and `$ENC_SNAP`. The old
volume and `$SNAP` are not encrypted, so the job is not done while they exist.

AWS: [Encrypt unencrypted resources](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-encryption.html),
[copy a snapshot](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-copy-snapshot.html).
